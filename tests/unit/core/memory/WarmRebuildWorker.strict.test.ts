import { describe, expect, it } from "vitest";
import { Bm25Index } from "../../../../core/memory/Bm25Index.js";
import { DenseIndex } from "../../../../core/memory/DenseIndex.js";
import { warmRebuild } from "../../../../core/memory/WarmRebuildWorker.js";
import type { Embedder } from "../../../../core/memory/LocalEmbedder.js";

const rows = Array.from({ length: 65 }, (_, index) => ({ entryId: `record-${index}`, text: `controlled memory ${index}` }));
function controlled(overrides: Partial<Embedder> = {}): Embedder {
  return { dim: 2, backend: "configured", embed: async () => Float32Array.from([1, 0]), embedBatch: async texts => texts.map(() => Float32Array.from([1, 0])), ...overrides };
}

describe("strict production warm-rebuild controls", () => {
  it("uses exact batches of 32 and completes both indexes", async () => {
    const batches: number[] = [], bm25 = new Bm25Index(), dense = new DenseIndex({ dim: 2 });
    const result = await warmRebuild({ loadAll: async () => rows, fingerprint: async () => "65:committed-revision" }, controlled({ embedBatch: async texts => { batches.push(texts.length); return texts.map(() => Float32Array.from([1, 0])); } }), bm25, dense, { requireDense: true });
    expect(batches).toEqual([32, 32, 1]);
    expect(result.indexed).toBe(65); expect(bm25.size).toBe(65); expect(dense.size).toBe(65);
  });

  it("fails on unavailable, missing, zero, nonfinite, wrong-width or hash vectors", async () => {
    const cases: Partial<Embedder>[] = [
      { embedBatch: async () => { throw new Error("local weights unavailable"); } },
      { embedBatch: async () => [] },
      { embedBatch: async texts => texts.map(() => Float32Array.from([0, 0])) },
      { embedBatch: async texts => texts.map(() => Float32Array.from([1, Number.NaN])) },
      { embedBatch: async texts => texts.map(() => Float32Array.from([1])) },
      { backend: "hash-fallback" },
    ];
    for (const overrides of cases) {
      const dense = new DenseIndex({ dim: 2 });
      await expect(warmRebuild({ loadAll: async () => rows }, controlled(overrides), new Bm25Index(), dense, { requireDense: true })).rejects.toThrow();
      expect(dense.size).toBe(0);
    }
  });

  it("aborts before any source work and before adding an awaited batch", async () => {
    const controller = new AbortController(); let loads = 0;
    controller.abort();
    await expect(warmRebuild({ loadAll: async () => { loads++; return rows; } }, controlled(), new Bm25Index(), new DenseIndex({ dim: 2 }), { requireDense: true, signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(loads).toBe(0);
    const during = new AbortController(), dense = new DenseIndex({ dim: 2 });
    await expect(warmRebuild({ loadAll: async () => rows }, controlled({ embedBatch: async texts => { during.abort(); return texts.map(() => Float32Array.from([1, 0])); } }), new Bm25Index(), dense, { requireDense: true, signal: during.signal })).rejects.toThrow(/cancelled/);
    expect(dense.size).toBe(0);
  });

  it("refuses a changed source fingerprint and invalid batch bounds", async () => {
    let revision = "before";
    await expect(warmRebuild({ loadAll: async () => rows, fingerprint: async () => revision }, controlled({ embedBatch: async texts => { revision = "after"; return texts.map(() => Float32Array.from([1, 0])); } }), new Bm25Index(), new DenseIndex({ dim: 2 }), { requireDense: true })).rejects.toThrow(/changed during/);
    for (const batchSize of [0, -1, 1.5, Number.NaN, 1025]) await expect(warmRebuild({ loadAll: async () => rows }, controlled(), new Bm25Index(), new DenseIndex({ dim: 2 }), { batchSize })).rejects.toThrow(/batch size/);
  });
});
