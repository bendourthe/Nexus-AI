import { describe, expect, it } from "vitest";
import { assertNativeToolGroups } from "../../../core/chat/nativeToolGroups.js";
import { parseTranscriptNativeHistory, sameTranscriptOwner, TranscriptOwnerSchema } from "../../../core/chat/transcript.js";

const batch = [
  { role: "assistant", content: "", tool_calls: [{ id: "call-a", function: { name: "read_file", arguments: { path: "README.md" } } }] },
  { role: "tool", content: "local content", tool_name: "read_file", tool_call_id: "call-a" },
  { role: "assistant", content: "Complete reply" },
];
describe("durable transcript boundary", () => {
  it("retains a complete native batch and detaches its JSON values", () => {
    const value = parseTranscriptNativeHistory(batch);
    expect(value).toEqual(batch);
    expect(value).not.toBe(batch);
    expect(value[0]?.tool_calls?.[0]?.function.arguments).not.toBe(batch[0]?.tool_calls?.[0]?.function.arguments);
  });

  it.each([
    [batch[0]],
    [batch[1]],
    [batch[0], { ...batch[1], tool_call_id: "foreign-call" }],
    [batch[0], { ...batch[1], tool_name: "wrong_tool" }],
    [batch[0], { role: "user", content: "interleaving turn" }, batch[1]],
    [batch[0], batch[1], batch[0], batch[1]],
    [{ role: "user", content: "wrong owner", tool_calls: batch[0]?.tool_calls }, batch[1]],
    [{ role: "assistant", content: "wrong result owner", tool_call_id: "call-a", tool_name: "read_file" }],
  ])("refuses incomplete or mismatched native ownership %#", (...entries) => {
    expect(() => parseTranscriptNativeHistory(entries)).toThrow();
  });

  it("applies the same group ownership rule before provider conversion", () => {
    expect(() => assertNativeToolGroups(batch)).not.toThrow();
    expect(() => assertNativeToolGroups([batch[0]!, { role: "user", content: "wrong boundary" }, batch[1]!])).toThrow(/Incomplete/);
  });

  it("keeps legacy text-tool labels distinct from declared native ownership", () => {
    const legacy = [{ role: "user", content: "Text tool envelope", tool_name: "read_file" }];
    expect(() => assertNativeToolGroups(legacy, { allowLegacyToolLabels: true })).not.toThrow();
    expect(() => parseTranscriptNativeHistory(legacy)).toThrow(/ownership/);
    expect(() => assertNativeToolGroups([{ ...legacy[0], role: "user", tool_call_id: "undeclared" }], { allowLegacyToolLabels: true })).toThrow(/ownership/);
  });

  it("refuses invalid argument JSON and oversized persisted native text", () => {
    expect(() => parseTranscriptNativeHistory([{ role: "assistant", content: "", tool_calls: [{ id: "a", function: { name: "read_file", arguments: { bad: Infinity } } }] }])).toThrow();
    expect(() => parseTranscriptNativeHistory([{ role: "assistant", content: "x".repeat(1_048_577) }])).toThrow(/bounded/);
  });

  it("redacts recognized synthetic credentials while retaining the native structure", () => {
    const synthetic = "gh" + "p_" + "x".repeat(36);
    const parsed = parseTranscriptNativeHistory([{ role: "assistant", content: synthetic }]);
    expect(parsed[0]?.content).not.toContain(synthetic);
    expect(parsed[0]?.role).toBe("assistant");
  });

  it("binds revision identity to its branch, continuation and family epoch", () => {
    const owner = TranscriptOwnerSchema.parse({ rootChatId: "root", chatId: "branch", parentChatId: "root", parentMessageId: "split", continuationId: "continuation", activeLeafChatId: "branch", familyRevision: 1, revision: 2 });
    expect(sameTranscriptOwner(owner, { ...owner })).toBe(true);
    for (const changed of [{ chatId: "other" }, { parentChatId: null }, { parentMessageId: "other" }, { continuationId: "other" }, { activeLeafChatId: "root" }, { familyRevision: 2 }, { revision: 3 }]) expect(sameTranscriptOwner(owner, { ...owner, ...changed })).toBe(false);
    expect(TranscriptOwnerSchema.safeParse({ ...owner, revision: -1 }).success).toBe(false);
  });
});
