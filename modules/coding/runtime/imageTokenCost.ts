/**
 * v2.17.0 T138 (DF-297): measured prompt-token cost of one image, per runtime tag.
 *
 * The request budget refuses images whose cost it cannot count (0ae0908d), so a
 * pasted image never reached the coding model. Costs here are measured locally,
 * never guessed: each value is the largest `prompt_eval_count` increase one image
 * caused, plus a small margin, and the response-integrity check still rejects a
 * reply whose provider count shows the reservation was too small.
 *
 * gemma4:12b (Ollama 0.32.15, 2026-11-28, same text with and without one PNG):
 * 64x64 +51, 1024x256 +107, 256x2048 +217, 1024x1024 +258, 2048x2048 +258; two
 * images (64x64 and 1024x1024) added +309, the sum. The model caps an image at
 * 258 tokens, so 258 bounds every size; 264 adds about 2%.
 */

import { foldModelId } from "../../../core/registry/modelAliases.js";

const IMAGE_TOKENS_BY_RUNTIME_TAG: Readonly<Record<string, number>> = {
  "gemma4:12b": 264,
};

/** Tokens to reserve per image for this model, or undefined when no cost was measured. */
export function imageTokenCost(modelId: string): number | undefined {
  return IMAGE_TOKENS_BY_RUNTIME_TAG[foldModelId(modelId)];
}
