import { describe, expect, it } from "vitest";
import { kvBytesFor, largestWindowThatFits } from "../../../../core/registry/kvFootprint.js";
import models from "./fixtures/kv-model-info.json";

describe("verbose f16 attention layouts", () => {
  const expected = {
    "gemma4:12b": [402653184, 2483027968],
    "qwen3.5:9b": [134217728, 4294967296],
    // GGUF layers 5, 12, 19, 26, 33, 42, 52 each store 2 heads x (128 + 128) x 2 bytes per token.
    "nemotron-3.5-lightning:30b": [29360128, 939524096],
    "gpt-oss:20b": [103809024, 3224371200],
    "qwen2.5-coder:14b": [805306368, 25769803776],
  };
  for (const model of Object.keys(expected) as Array<keyof typeof expected>) {
    it(model, () => {
      [4096, 131072].forEach((tokens, i) => {
        expect(kvBytesFor(models[model], tokens)).toEqual({ kind: "known", bytes: expected[model][i] });
      });
    });
  }
  it("excludes shared trailing layers and compares exact rung boundaries", () => {
    const info = { ...models["qwen2.5-coder:14b"], "qwen2.attention.shared_kv_layers": 24 };
    expect(largestWindowThatFits(402653184 + 100, 100, info, [8192, 4096])).toBe(4096);
    expect(largestWindowThatFits(402653184 + 99, 100, info, [4096])).toBe(0);
  });
  it.each(["head_count_kv", "sliding_window_pattern", "unrecognized_layout"])("rejects %s", key => {
    const reason = "gemma4.attention." + key;
    expect(kvBytesFor({ ...models["gemma4:12b"], [reason]: [false] }, 4096)).toEqual({ kind: "unknown", reason });
  });
});
