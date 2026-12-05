// v2.17.0 T112 (DF-305): Chat sends an explicit, growing context window instead
// of letting Ollama run it at its default and truncate silently.
import { describe, expect, it } from "vitest";
import type { LLMChatRequest, LLMClient, LLMContextWindowInfo } from "../../modules/coding/llm/types";
import { createChatMessageHandler } from "../sidecar/src/chat/chatMessageHandler";
import { requireModel } from "../sidecar/src/coding/models";

function scripted(info: () => Promise<LLMContextWindowInfo>) {
  const requests: LLMChatRequest[] = [];
  const llm: LLMClient = {
    async checkHealth() { return true; },
    async listModels() { return []; },
    async *streamChat(request: LLMChatRequest) {
      requests.push(request);
      yield { message: { role: "assistant", content: "ok" }, done: false };
      yield { message: { role: "assistant", content: "" }, done: true };
    },
    inspectContextWindow: info,
  };
  return { llm, requests };
}
const model = requireModel("gemma4:12b");
const info = (loaded: number | null): (() => Promise<LLMContextWindowInfo>) => async () => ({ model: "gemma4:12b", loadedContextTokens: loaded, maximumContextTokens: 262_144, configuredContextTokens: null });

describe("Chat request context window", () => {
  it("keeps a loaded window that holds a short chat, so the model is not reloaded", async () => {
    const f = scripted(info(4_096));
    await createChatMessageHandler({ llm: f.llm })({ sessionId: "s", model, messages: [{ role: "user", content: "Say hello." }] });
    expect(f.requests[0]?.options?.num_ctx).toBe(4_096);
  });

  it("grows along the ladder when the conversation outgrows the loaded window", async () => {
    const f = scripted(info(4_096));
    const history = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: "x".repeat(2_400) }));
    await createChatMessageHandler({ llm: f.llm })({ sessionId: "s", model, messages: history });
    // About 7,250 input tokens plus the 2,048 reply reserve needs the 16,384 step.
    expect(f.requests[0]?.options?.num_ctx).toBe(16_384);
  });

  it("fails the turn with a clear reason when the runtime cannot report its window", async () => {
    const f = scripted(async () => { throw new Error("runtime unreachable"); });
    const events = await createChatMessageHandler({ llm: f.llm })({ sessionId: "s", model, messages: [{ role: "user", content: "Hi" }] });
    expect(f.requests).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ kind: "done", finishReason: expect.stringContaining("Could not determine the context window: runtime unreachable") });
  });
});
