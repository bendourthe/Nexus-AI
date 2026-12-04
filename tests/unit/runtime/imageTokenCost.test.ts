// v2.17.0 T138 (DF-297): images are budgeted at a measured per-model cost, never guessed.
import { describe, expect, it } from "vitest";

import { imageTokenCost } from "../../../modules/coding/runtime/imageTokenCost.js";
import { allocateRequestBudget } from "../../../modules/coding/runtime/outputBudget.js";
import type { LLMChatRequest } from "../../../modules/coding/llm/types.js";

const IMAGE = "A".repeat(400_000); // ~300 KB of base64: far more bytes than the image costs in tokens.

function request(images?: string[]): LLMChatRequest {
  return { model: "gemma4:12b", stream: true, messages: [{ role: "user", content: "Describe this image.", ...(images ? { images } : {}) }] };
}

describe("imageTokenCost", () => {
  it("knows the measured Gemma 4 12B cost under its catalog id and runtime tag", () => {
    expect(imageTokenCost("gemma4:12b")).toBe(264);
    expect(imageTokenCost("gemma-4-12b-it-gguf")).toBe(264);
  });

  it("has no cost for a model that was not measured", () => {
    expect(imageTokenCost("qwen3:8b")).toBeUndefined();
  });
});

describe("allocateRequestBudget with images", () => {
  it("still refuses images when the model's image cost is unknown", () => {
    expect(() => allocateRequestBudget({ request: request([IMAGE]), contextTokens: 8_192, outputTokens: 1_024, contextSource: "configured" }))
      .toThrow(/Image token cost is unknown/);
  });

  it("counts each image at its measured cost instead of its base64 size, so it fits", () => {
    const text = allocateRequestBudget({ request: request(), contextTokens: 8_192, outputTokens: 1_024, contextSource: "configured" });
    const withImages = allocateRequestBudget({ request: request([IMAGE, IMAGE]), contextTokens: 8_192, outputTokens: 1_024, contextSource: "configured", imageTokens: 264 });
    expect(withImages.budget.fits).toBe(true);
    // The two images cost 2 x 264 tokens; the "images" field name and its JSON add only a few bytes.
    expect(withImages.budget.estimatedInputTokens - text.budget.estimatedInputTokens).toBeGreaterThanOrEqual(2 * 264);
    expect(withImages.budget.estimatedInputTokens - text.budget.estimatedInputTokens).toBeLessThan(2 * 264 + 20);
    // The request sent to the model still carries the images.
    expect(withImages.request.messages[0]?.images).toEqual([IMAGE, IMAGE]);
  });
});
