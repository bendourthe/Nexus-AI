import { describe, expect, it } from "vitest";

import type { ModelSpec } from "../../../../core/registry/catalog.js";
import { admittedTuningGguf, filterTuningBaseModels } from "../../../../core/tuning/baseModels.js";

function spec(partial: Partial<ModelSpec> & Pick<ModelSpec, "id" | "type">): ModelSpec {
  return {
    family: "x",
    name: partial.id,
    tag: "latest",
    displayName: partial.displayName ?? partial.id,
    ...partial,
  } as ModelSpec;
}

describe("filterTuningBaseModels", () => {
  it("keeps coding-eligible LLMs that fit the host tier", () => {
    const models = filterTuningBaseModels(
      [
        spec({ id: "tiny", type: "llm", codingEligible: true, requiredVramGB: 4 }),
        spec({ id: "huge", type: "llm", hideBelowVramGB: 32 }),
        spec({ id: "sam", type: "image", codingEligible: false }),
        spec({ id: "draft", type: "llm", codingEligible: false }),
        spec({ id: "paint", type: "llm", diffusion: true }),
        spec({ id: "vlm", type: "llm", vision: true, codingEligible: true }),
      ],
      { hostVramGB: 16 },
    );
    expect(models.map((m) => m.id)).toEqual(["tiny", "vlm"]);
    expect(models.find((m) => m.id === "vlm")?.vision).toBe(true);
  });
});

describe("admittedTuningGguf", () => {
  const pin = "AB".repeat(32);
  const gguf = (sha256: string, file = "model.gguf") => ({ path: file, sha256 }) as never;
  const catalog = [
    spec({ id: "pinned", type: "llm", weights: { files: [gguf(pin), { path: "README.md", sha256: "1".repeat(64) } as never] } as never }),
    spec({ id: "placeholder", type: "llm", weights: { files: [gguf("0".repeat(64))] } as never }),
    spec({ id: "split", type: "llm", weights: { files: [gguf(pin, "a.gguf"), gguf(pin, "b.gguf")] } as never }),
    spec({ id: "big", type: "llm", hideBelowVramGB: 32, weights: { files: [gguf(pin)] } as never }),
    spec({ id: "sam", type: "image", weights: { files: [gguf(pin)] } as never }),
  ];

  it("returns the lowercased pin of an admitted base's single GGUF", () => {
    expect(admittedTuningGguf(catalog, "pinned", { hostVramGB: 16 })).toBe(pin.toLowerCase());
  });

  it.each(["placeholder", "split", "big", "sam", "absent"])("refuses %s", (id) => {
    expect(admittedTuningGguf(catalog, id, { hostVramGB: 16 })).toBeNull();
  });
});
