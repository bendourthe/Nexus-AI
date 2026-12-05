// v2.17.0 T138 (DF-292): the model's thinking reaches the panel for a collapsed
// display, in both engines, and never joins the reply, the history or the parse.
import { describe, expect, it, vi } from "vitest";

import { AgentLoop } from "../../../modules/coding/tools/AgentLoop.js";
import { HeadlessAgentSession, type HeadlessAgentEvent } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import { collectMessages, makeConversationManager, makeMultiResponseOllamaClient, mockOf } from "../../helpers/factories.js";

const CHUNKS = [
  { message: { role: "assistant", content: "", thinking: "The user greets me. " }, done: false },
  { message: { role: "assistant", content: "", thinking: "Reply briefly." }, done: false },
  { message: { role: "assistant", content: "Hello! I'm Nexus." }, done: true, done_reason: "stop" },
];

describe("model thinking", () => {
  it("VS Code agent loop posts thinking as reasoningDelta and keeps it out of the reply", async () => {
    const client = makeMultiResponseOllamaClient([""]);
    vi.mocked(client.streamChat).mockImplementation(() => (async function* () { for (const c of CHUNKS) yield c; })());
    const manager = makeConversationManager();
    const registry = mockOf<ToolRegistry>({ execute: vi.fn(), register: vi.fn(), has: vi.fn(() => true) });
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, manager, registry, "gemma4:12b").run(postMessage);
    const reasoning = posted.filter((m) => m.type === "reasoningDelta").map((m) => (m as { text: string }).text);
    expect(reasoning).toEqual(["The user greets me. ", "Reply briefly."]);
    const tokens = posted.filter((m) => m.type === "token").map((m) => (m as { value: string }).value).join("");
    expect(tokens).toBe("Hello! I'm Nexus.");
    const assistant = manager.getHistory().filter((m) => m.role === "assistant").map((m) => m.content);
    expect(assistant.join("")).not.toContain("greets me");
  });

  it("VS Code agent loop retries a step cut off by the default reply limit once, with double the room (DF-294)", async () => {
    const client = makeMultiResponseOllamaClient([""]);
    const budgets: Array<number | undefined> = [];
    let call = 0;
    vi.mocked(client.streamChat).mockImplementation((request) => {
      budgets.push((request as { options?: { num_predict?: number } }).options?.num_predict);
      call += 1;
      const cut = call === 1;
      return (async function* () {
        yield { message: { role: "assistant", content: cut ? "partial thought that never ends" : "Done: nothing to change." }, done: true, done_reason: cut ? "length" : "stop" };
      })();
    });
    const manager = makeConversationManager();
    const registry = mockOf<ToolRegistry>({ execute: vi.fn(), register: vi.fn(), has: vi.fn(() => true) });
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, manager, registry, "gemma4:12b").run(postMessage);
    expect(budgets).toEqual([1024, 2048]);
    expect(posted.some((m) => m.type === "error")).toBe(false);
    expect(posted).toContainEqual({ type: "token", value: expect.stringContaining("retrying it with 2048 reply tokens") });
    const assistant = manager.getHistory().filter((m) => m.role === "assistant").map((m) => m.content).join("");
    expect(assistant).toBe("Done: nothing to change.");
  });

  it("VS Code agent loop keeps doubling up to the 4,096 cap, then stops with a clear error (DF-295)", async () => {
    const client = makeMultiResponseOllamaClient([""]);
    vi.mocked(client.streamChat).mockImplementation(() => (async function* () {
      yield { message: { role: "assistant", content: "still thinking" }, done: true, done_reason: "length" };
    })());
    const registry = mockOf<ToolRegistry>({ execute: vi.fn(), register: vi.fn(), has: vi.fn(() => true) });
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, makeConversationManager(), registry, "gemma4:12b").run(postMessage);
    const budgets = vi.mocked(client.streamChat).mock.calls.map(([request]) => (request as { options?: { num_predict?: number } }).options?.num_predict);
    expect(budgets).toEqual([1024, 2048, 4096]);
    expect(posted).toContainEqual({ type: "error", text: expect.stringContaining("4096 tokens even after automatic retries") });
  });

  it("desktop headless session emits thinking as reasoning events and keeps it out of the final text", async () => {
    const llm = {
      async checkHealth() { return true; },
      async listModels() { return []; },
      async *streamChat(_request: LLMChatRequest) { for (const c of CHUNKS) yield c; },
    } as LLMClient;
    const events: HeadlessAgentEvent[] = [];
    const result = await new HeadlessAgentSession(llm, []).run({
      task: "Hi",
      workdir: process.cwd(),
      model: "gemma4:12b",
      llmOptions: { num_ctx: 32_768 },
      onEvent: (event) => events.push(event),
    });
    expect(events.filter((e) => e.kind === "reasoning").map((e) => (e as { text: string }).text)).toEqual(["The user greets me. ", "Reply briefly."]);
    expect(result.finalText).toBe("Hello! I'm Nexus.");
  });
});
