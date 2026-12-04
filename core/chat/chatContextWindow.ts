/**
 * v2.17.0 T112 (DF-305): the context window the Chat pillar runs at.
 *
 * Chat used to send no window, so Ollama ran it at its default (4,096 on the
 * qualification host) while the composer measured context against the
 * model's catalog window (256K for Gemma 4 12B): a long chat read 0%, the
 * compact control never appeared, and Ollama silently dropped the oldest
 * messages. Chat now sends an explicit window that grows along the same
 * ladder the Agents pillar uses, up to a ceiling, and the composer measures
 * against that ceiling, so compaction is offered once half of it is used.
 */

/** Window steps Chat grows through; the same values as the Agents cold ladder. */
export const CHAT_CONTEXT_LADDER: readonly number[] = [4_096, 8_192, 16_384, 32_768];

/** Tokens kept free for the reply (reasoning plus visible text). */
export const CHAT_REPLY_RESERVE_TOKENS = 2_048;

/** Characters per token used for the request estimate (same rule as outputBudget). */
export const CHAT_CHARS_PER_TOKEN = 4;

/**
 * The largest window Chat will request for a model: the top ladder step, or
 * the model's own maximum when that is smaller. `null` when the maximum is
 * unknown or invalid.
 */
export function chatContextCeiling(modelMaximum: number | null | undefined): number | null {
  if (typeof modelMaximum !== "number" || !Number.isSafeInteger(modelMaximum) || modelMaximum <= 0) return null;
  return Math.min(CHAT_CONTEXT_LADDER[CHAT_CONTEXT_LADDER.length - 1] ?? modelMaximum, modelMaximum);
}

/**
 * The window to send for one Chat request. A window already loaded is kept
 * when it holds the request and does not exceed the ceiling, so the model is
 * not reloaded needlessly; otherwise the smallest ladder step that holds the
 * request plus the reply reserve, capped at the ceiling. A request larger
 * than the ceiling gets the ceiling; the composer has shown compaction long
 * before that point.
 */
export function selectChatContextWindow(input: {
  readonly estimatedInputTokens: number;
  readonly modelMaximum: number;
  readonly loadedTokens?: number | null;
}): number {
  const ceiling = chatContextCeiling(input.modelMaximum);
  if (ceiling === null) throw new RangeError("Chat needs a valid model context maximum.");
  if (!Number.isFinite(input.estimatedInputTokens) || input.estimatedInputTokens < 0) throw new RangeError("Chat request estimate must be a nonnegative number.");
  const needed = Math.ceil(input.estimatedInputTokens) + CHAT_REPLY_RESERVE_TOKENS;
  const loaded = input.loadedTokens;
  if (typeof loaded === "number" && Number.isSafeInteger(loaded) && loaded >= needed && loaded <= ceiling) return loaded;
  for (const step of CHAT_CONTEXT_LADDER) {
    if (step > ceiling) break;
    if (step >= needed) return step;
  }
  return ceiling;
}
