// v2.17.0 T112 (DF-305): the Chat context window rule.
import { describe, expect, it } from "vitest";
import { CHAT_REPLY_RESERVE_TOKENS, chatContextCeiling, selectChatContextWindow } from "../../../../core/chat/chatContextWindow.js";

describe("chatContextCeiling", () => {
  it("is the top ladder step, or a smaller model maximum, and null when unknown", () => {
    expect(chatContextCeiling(262_144)).toBe(32_768);
    expect(chatContextCeiling(8_192)).toBe(8_192);
    expect(chatContextCeiling(null)).toBeNull();
    expect(chatContextCeiling(0)).toBeNull();
  });
});

describe("selectChatContextWindow", () => {
  it.each([
    [0, null, 4_096],
    [4_096 - CHAT_REPLY_RESERVE_TOKENS, null, 4_096],
    [4_096 - CHAT_REPLY_RESERVE_TOKENS + 1, null, 8_192],
    [20_000, null, 32_768],
    [90_000, null, 32_768],
  ])("input %i tokens (loaded %s) selects %i", (estimatedInputTokens, loadedTokens, expected) => {
    expect(selectChatContextWindow({ estimatedInputTokens, modelMaximum: 262_144, loadedTokens })).toBe(expected);
  });

  it("keeps a loaded window that fits and is within the ceiling, and ignores one that does not", () => {
    expect(selectChatContextWindow({ estimatedInputTokens: 1_000, modelMaximum: 262_144, loadedTokens: 16_384 })).toBe(16_384);
    expect(selectChatContextWindow({ estimatedInputTokens: 1_000, modelMaximum: 262_144, loadedTokens: 131_072 })).toBe(4_096);
    expect(selectChatContextWindow({ estimatedInputTokens: 5_000, modelMaximum: 262_144, loadedTokens: 4_096 })).toBe(8_192);
  });

  it("never exceeds a small model maximum and refuses an invalid one", () => {
    expect(selectChatContextWindow({ estimatedInputTokens: 10_000, modelMaximum: 2_048 })).toBe(2_048);
    expect(() => selectChatContextWindow({ estimatedInputTokens: 1, modelMaximum: 0 })).toThrow(RangeError);
  });
});
