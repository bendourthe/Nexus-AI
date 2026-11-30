// v2.17.0 T138 (DF-293): "announce and stop" replies continue once in both coding engines.
import { describe, expect, it, vi } from "vitest";

import { AgentLoop } from "../../../modules/coding/tools/AgentLoop.js";
import { ANNOUNCED_ACTION_NUDGE, EMPTY_REPLY_ERROR, announcesNextAction } from "../../../modules/coding/tools/announcedAction.js";
import { HeadlessAgentSession } from "../../../modules/coding/runtime/HeadlessAgentSession.js";
import type { LLMChatRequest, LLMClient } from "../../../modules/coding/llm/types.js";
import type { ToolRegistry } from "../../../modules/coding/tools/ToolRegistry.js";
import { collectMessages, makeConversationManager, makeMultiResponseOllamaClient, mockOf } from "../../helpers/factories.js";

const ANNOUNCE = "I will start by listing the contents of the current directory to understand the project structure.";

describe("announcesNextAction", () => {
  it.each([
    ANNOUNCE,
    "Let me read src/price.js first.",
    "Sure. I'll run node --test to see what fails.",
    "I'm going to inspect the failing test.",
  ])("treats %j as an announcement", (reply) => {
    expect(announcesNextAction(reply)).toBe(true);
  });

  it.each([
    "Hello! I'm Nexus. What are you working on today?",
    "Let me know if you want anything else.",
    "I fixed applyDiscount and slugify; node --test now passes 2/2.",
    "",
  ])("treats %j as an answer", (reply) => {
    expect(announcesNextAction(reply)).toBe(false);
  });
});

function registry(): ToolRegistry {
  return mockOf<ToolRegistry>({
    execute: vi.fn().mockResolvedValue({ id: "c", success: true, output: "src/\ntest/\npackage.json" }),
    register: vi.fn(),
    has: vi.fn(() => true),
  });
}

describe("announce-and-stop continuation", () => {
  it("VS Code agent loop continues once, then runs the tool the model calls", async () => {
    const tools = registry();
    const client = makeMultiResponseOllamaClient([
      ANNOUNCE,
      '<|tool_call>call:list_directory{path:<|"|>.<|"|>}<tool_call|>',
      "The project has src/ and test/.",
    ]);
    const manager = makeConversationManager();
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, manager, tools, "gemma4:12b").run(postMessage);
    const users = vi.mocked(manager.addUserMessage).mock.calls.map((c) => c[0]);
    expect(users.filter((u) => u === ANNOUNCED_ACTION_NUDGE)).toHaveLength(1);
    expect(tools.execute).toHaveBeenCalledTimes(1);
    expect(posted.filter((m) => m.type === "messageComplete").length).toBeGreaterThanOrEqual(2);
  });

  it("VS Code agent loop accepts a second announcement as the answer", async () => {
    const client = makeMultiResponseOllamaClient([ANNOUNCE, ANNOUNCE, "unused"]);
    const manager = makeConversationManager();
    await new AgentLoop(client, manager, registry(), "gemma4:12b").run(collectMessages().postMessage);
    expect(vi.mocked(client.streamChat).mock.calls.length).toBe(2);
  });

  it("VS Code agent loop continues an empty reply once, then reports a second empty reply (DF-296)", async () => {
    const client = makeMultiResponseOllamaClient(["", "", "unused"]);
    const manager = makeConversationManager();
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, manager, registry(), "gemma4:12b").run(postMessage);
    expect(vi.mocked(client.streamChat).mock.calls.length).toBe(2);
    expect(vi.mocked(manager.addUserMessage).mock.calls.map((c) => c[0])).toContain(ANNOUNCED_ACTION_NUDGE);
    expect(posted).toContainEqual({ type: "error", text: EMPTY_REPLY_ERROR });
  });

  it("VS Code agent loop finishes normally when the continuation answers", async () => {
    const client = makeMultiResponseOllamaClient(["", "The tests already pass; nothing to change."]);
    const { posted, postMessage } = collectMessages();
    await new AgentLoop(client, makeConversationManager(), registry(), "gemma4:12b").run(postMessage);
    expect(posted.some((m) => m.type === "error")).toBe(false);
    expect(posted.some((m) => m.type === "messageComplete")).toBe(true);
  });

  it("desktop headless session reports a reply that stays empty instead of finishing with nothing", async () => {
    let n = 0;
    const llm = {
      async checkHealth() { return true; },
      async listModels() { return []; },
      async *streamChat(_request: LLMChatRequest) {
        n += 1;
        yield { message: { role: "assistant", content: "" }, done: true, done_reason: "stop" };
      },
    } as LLMClient;
    const result = await new HeadlessAgentSession(llm, []).run({ task: "Fix it.", workdir: process.cwd(), model: "gemma4:12b", llmOptions: { num_ctx: 32_768 } });
    expect(n).toBe(2);
    expect(result.finishReason).toBe("error");
    expect(result.error).toBe(EMPTY_REPLY_ERROR);
  });

  it("desktop headless session continues once and then finishes on the answer", async () => {
    const replies = [ANNOUNCE, "Nothing to change; the listing shows the project."];
    let n = 0;
    const llm = {
      async checkHealth() { return true; },
      async listModels() { return []; },
      async *streamChat(_request: LLMChatRequest) {
        yield { message: { role: "assistant", content: replies[n++] ?? "" }, done: true, done_reason: "stop" };
      },
    } as LLMClient;
    const result = await new HeadlessAgentSession(llm, []).run({ task: "Look at the project.", workdir: process.cwd(), model: "gemma4:12b", llmOptions: { num_ctx: 32_768 } });
    expect(n).toBe(2);
    expect(result.finishReason).toBe("done");
    expect(result.finalText).toContain("Nothing to change");
  });
});
